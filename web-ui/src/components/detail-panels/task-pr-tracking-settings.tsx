// PRTRACK-1 / PRLINK-10 / AUTOREV-07: the single tracking settings/status
// section inside the task-detail PRs view. Reads the tracking state supplied
// by the PRs view (task-pr-tracking-panel) and mutates server-owned settings
// through the same frozen consumer API. With zero installed consumers the
// section degrades to the (disabled) checkbox pair; while tracking data is
// loading or failed with consumers installed, it renders nothing (the stored
// PR list in the PRs view is independent of these branches).
//
// AUTOREV-07 adds auto-review controls: enable toggle (default on), harness
// choice (inherit + concrete harnesses), iteration override (1–64), approval
// tri-state (true/false/inherit), and operator status/blockers display.

import { AlertTriangle, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "@/components/ui/cn";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import type {
	RuntimeTaskPullRequest,
	RuntimeTaskTrackingStateResponse,
	RuntimeConfigResponse,
} from "@/runtime/types";
import type { BoardCard } from "@/types";
import { toCanonicalPrKeyForLink } from "@/utils/pr-tracking";
import { TaskPrCommentHandlingPanel } from "../task-pr-comment-handling-panel";
import { TaskPrAutoMergeSettings } from "./task-pr-auto-merge-settings";

function prLabel(link: RuntimeTaskPullRequest): string {
	return `${link.repository}#${link.number}`;
}

function formatAsOf(timestamp: number | null): string | null {
	if (timestamp === null) {
		return null;
	}
	return new Date(timestamp).toLocaleTimeString();
}

function PrTrackingCheckbox({
	label,
	hint,
	checked,
	disabled,
	acting,
	onChange,
}: {
	label: string;
	hint: string | null;
	checked: boolean;
	disabled: boolean;
	acting: boolean;
	onChange: (next: boolean) => void;
}): React.ReactElement {
	return (
		<label
			className={cn(
				"flex items-start gap-2 text-xs text-text-secondary",
				!disabled && "cursor-pointer hover:text-text-primary",
			)}
		>
			<input
				type="checkbox"
				checked={checked}
				disabled={disabled || acting}
				onChange={(event) => onChange(event.target.checked)}
				className="mt-0.5 h-3.5 w-3.5 accent-(--color-accent)"
				aria-label={label}
			/>
			<span className="leading-tight">
				{label}
				{hint ? <span className="block text-text-tertiary">{hint}</span> : null}
			</span>
		</label>
	);
}

/**
 * Auto-review run state label for display.
 */
function autoReviewStateLabel(state: string): string {
	switch (state) {
		case "queued":
			return "Queued";
		case "running":
			return "Running";
		case "submitted":
			return "Submitted";
		case "stale":
			return "Stale";
		case "blocked":
			return "Blocked";
		case "iteration_limit_reached":
			return "Iteration limit reached";
		case "needs_attention":
			return "Needs attention";
		default:
			return state;
	}
}

/**
 * The PR tracking settings/status block: checkbox preferences (with
 * feature-unavailable / Cline-or-Pi hints), the separately labelled
 * Automation PR selector, blockers, repair-owner information, lifecycle
 * messages and the explicit Resume PR tracking action. Rendering or
 * toggling anything here never enables or resumes automation on its own —
 * the mutations hit the validated server routes.
 *
 * AUTOREV-07: adds auto-review controls and status display.
 */
export function TaskPrTrackingSettings({
	workspaceId,
	taskId,
	card,
	tracking,
	refetch,
}: {
	workspaceId: string | null;
	taskId: string;
	card: BoardCard;
	tracking: RuntimeTaskTrackingStateResponse | null;
	refetch: () => Promise<RuntimeTaskTrackingStateResponse | null>;
}): React.ReactElement | null {
	const client = getRuntimeTrpcClient(workspaceId);
	const [acting, setActing] = useState(false);

	// Fetch runtime config to get the review harness catalog.
	const configQueryFn = useMemo(
		() => () => getRuntimeTrpcClient(workspaceId).runtime.getConfig.query(),
		[workspaceId],
	);
	const { data: runtimeConfig } = useTrpcQuery<RuntimeConfigResponse>({
		enabled: workspaceId !== null,
		queryFn: configQueryFn,
	});

	const links = card.pullRequests ?? [];
	const selectionCandidates = useMemo(
		() =>
			links
				.map((link) => ({ prKey: toCanonicalPrKeyForLink(link), label: prLabel(link), url: link.url }))
				.filter((candidate) => candidate.prKey !== null),
		[links],
	);

	// The tracking state is still loading or the read failed: render nothing
	// here (the stored PR list above is unaffected).
	if (tracking === null) {
		return null;
	}

	const runMutation = async (mutation: () => Promise<unknown>): Promise<void> => {
		setActing(true);
		try {
			await mutation();
			await refetch();
		} catch {
			// The mutation response carries its own error; the next poll refreshes.
		} finally {
			setActing(false);
		}
	};

	const blockers = tracking.blockers;
	const asOf = formatAsOf(tracking.snapshot?.checkedAt ?? null);
	// MERGE-1: merge completion status line (the needs-human blocker above
	// carries the reason; this line shows the episode state itself).
	const terminalStopReason = tracking.terminalStop?.reason ?? null;
	const mergeStatusLine =
		terminalStopReason === "merged_completed"
			? "PR merged — task completed automatically."
			: terminalStopReason === "merged_reconciling"
				? "Merge completion in progress."
				: terminalStopReason === "merged_unresolved"
					? "Merge completion needs a human decision."
					: terminalStopReason === "closed_unmerged"
						? "PR closed without merging."
						: null;

	// AUTOREV-07: auto-review status from the durable state.
	const autoReviewState = tracking.autoReviewState;
	const autoReviewEffective = tracking.autoReviewEffective;
	const currentRun = autoReviewState?.runs?.[autoReviewState.runs.length - 1] ?? null;
	const episode = autoReviewState?.episode ?? null;

	// Harness options from the runtime config catalog.
	const harnessOptions = runtimeConfig?.reviewHarnessCatalog?.harnesses ?? [];

	return (
		<div className="border-b border-divider px-0 py-2">
			<div className="mb-1.5 flex items-center gap-2">
				<span className="text-xs font-medium text-text-primary" data-testid="task-pr-view-settings-title">
					PR tracking
				</span>
				{asOf ? (
					<span
						className="inline-flex items-center gap-1.5 text-[11px] text-text-tertiary"
						title={new Date(tracking.snapshot?.checkedAt ?? 0).toString()}
					>
						snapshot as of {asOf}
						{tracking.snapshot?.isStale ? " (stale)" : ""}
						<button
							type="button"
							aria-label="Refresh PR tracking state"
							onClick={() => void refetch()}
							className="inline-flex cursor-pointer rounded-sm p-0.5 hover:bg-surface-3 hover:text-text-primary"
						>
							<RefreshCw size={11} />
						</button>
					</span>
				) : null}
			</div>

			<div className="flex flex-col gap-1.5">
				{workspaceId !== null ? (
					<TaskPrCommentHandlingPanel workspaceId={workspaceId} taskId={taskId} pullRequests={links} />
				) : null}
				<PrTrackingCheckbox
					label="Auto complete when the PR merges"
					hint={null}
					checked={tracking.autoFinishOnMerge}
					disabled={false}
					acting={acting}
					onChange={(next) =>
						void runMutation(() =>
							client.workspace.prTracking.setTaskPrSettings.mutate({ taskId, autoFinishOnMerge: next }),
						)
					}
				/>
				<TaskPrAutoMergeSettings workspaceId={workspaceId} taskId={taskId} tracking={tracking} refetch={refetch} />

				{/* AUTOREV-07: Enable auto review toggle (default on). */}
				<PrTrackingCheckbox
					label="Enable auto review"
					hint="Default on. Tasks without an eligible selected PR produce no review work."
					checked={tracking.autoPrReviewEnabled}
					disabled={false}
					acting={acting}
					onChange={(next) =>
						void runMutation(() =>
							client.workspace.prTracking.setTaskPrSettings.mutate({ taskId, autoPrReviewEnabled: next }),
						)
					}
				/>

				{/* AUTOREV-07: Harness choice (inherit + concrete harnesses). */}
				<div className="flex items-center gap-2 text-xs text-text-secondary">
					<span>Auto-review harness</span>
					<select
						value={tracking.autoReviewHarnessOverride ?? ""}
						disabled={acting}
						onChange={(event) => {
							const value = event.target.value;
							void runMutation(() =>
								client.workspace.prTracking.setTaskPrSettings.mutate({
									taskId,
									autoReviewHarnessOverride: value === "" ? null : value,
								}),
							);
						}}
						aria-label="Auto-review harness"
						className="max-w-[220px] rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary"
					>
						<option value="">Inherit global default</option>
						{harnessOptions.map((harness) => (
							<option key={harness.id} value={harness.id} disabled={!harness.available}>
								{harness.label}
								{!harness.available ? ` (${harness.blocker ?? "unavailable"})` : ""}
							</option>
						))}
					</select>
				</div>

				{/* AUTOREV-07: Iteration override (1–64, null = inherit). */}
				<div className="flex items-center gap-2 text-xs text-text-secondary">
					<span>Max iterations</span>
					<input
						type="number"
						min={1}
						max={64}
						value={tracking.autoReviewMaxIterationsOverride ?? ""}
						placeholder="Inherit"
						disabled={acting}
						onChange={(event) => {
							const value = event.target.value;
							if (value === "") {
								void runMutation(() =>
									client.workspace.prTracking.setTaskPrSettings.mutate({
										taskId,
										autoReviewMaxIterationsOverride: null,
									}),
								);
							} else {
								const num = parseInt(value, 10);
								if (num >= 1 && num <= 64) {
									void runMutation(() =>
										client.workspace.prTracking.setTaskPrSettings.mutate({
											taskId,
											autoReviewMaxIterationsOverride: num,
										}),
									);
								}
							}
						}}
						aria-label="Max review iterations override"
						className="w-20 rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary"
					/>
				</div>

				{/* AUTOREV-07: Approval tri-state (true/false/inherit). */}
				<div className="flex items-center gap-2 text-xs text-text-secondary">
					<span>Reviewer can approve PR</span>
					<select
						value={
							tracking.autoReviewCanApproveOverride === null
								? "inherit"
								: tracking.autoReviewCanApproveOverride
								? "true"
								: "false"
						}
						disabled={acting}
						onChange={(event) => {
							const value = event.target.value;
							void runMutation(() =>
								client.workspace.prTracking.setTaskPrSettings.mutate({
									taskId,
									autoReviewCanApproveOverride:
										value === "inherit" ? null : value === "true",
								}),
							);
						}}
						aria-label="Reviewer can approve PR"
						className="max-w-[160px] rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary"
					>
						<option value="inherit">Inherit global default</option>
						<option value="true">Yes</option>
						<option value="false">No</option>
					</select>
				</div>
			</div>

			{/* AUTOREV-07: Auto-review operator status display. */}
			{autoReviewEffective || currentRun || episode ? (
				<div className="mt-2 rounded-md border border-divider bg-surface-1 px-2 py-1.5">
					<div className="text-xs font-medium text-text-primary">Auto-review status</div>
					<div className="mt-1 flex flex-col gap-0.5 text-xs text-text-secondary">
						{autoReviewEffective ? (
							<>
								<div>
									Effective harness:{" "}
									{autoReviewEffective.harnessId ?? "none"}
									{autoReviewEffective.harnessAvailable ? "" : " (unavailable)"}
								</div>
								{autoReviewEffective.harnessBlocker ? (
									<div className="text-status-orange">{autoReviewEffective.harnessBlocker}</div>
								) : null}
								<div>
									Max iterations: {autoReviewEffective.maxIterations} · Can approve:{" "}
									{autoReviewEffective.canApprove ? "yes" : "no"}
								</div>
							</>
						) : null}
						{episode ? (
							<div>
								Episode: {episode.activated ? "active" : "inactive"} · Launches used:{" "}
								{episode.launchesUsed}
							</div>
						) : null}
						{currentRun ? (
							<div>
								Current run: {autoReviewStateLabel(currentRun.state)}
								{currentRun.reason ? ` — ${currentRun.reason}` : ""}
							</div>
						) : null}
					</div>
					{/* Resume/reset automation action at the cap. */}
					{currentRun?.state === "iteration_limit_reached" || currentRun?.state === "needs_attention" ? (
						<button
							type="button"
							disabled={acting}
							onClick={() =>
								void runMutation(() =>
									client.workspace.prTracking.resetAutoReviewEpisode.mutate({ taskId }),
								)
							}
							className="mt-1 inline-flex items-center gap-1 rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary hover:bg-surface-3 disabled:opacity-50"
						>
							<RefreshCw size={12} />
							Resume/reset automation
						</button>
					) : null}
				</div>
			) : null}

			{mergeStatusLine ? <div className="mt-2 text-xs text-text-secondary">{mergeStatusLine}</div> : null}

			{/* The server already resolves a sole linked PR. */}
			{selectionCandidates.length === 1 &&
			selectionCandidates[0]?.prKey === tracking.selectedAutomationPrKey ? (
				<div className="mt-2 flex items-center gap-2 text-xs text-text-secondary">
					<span>Automation PR</span>
					<span>{selectionCandidates[0].label} (automatic)</span>
				</div>
			) : null}
			{selectionCandidates.length > 1 ? (
				<div className="mt-2 flex items-center gap-2 text-xs text-text-secondary">
					<span>Automation PR</span>
					{/* Use the resolved selection rather than a dangling explicit key. */}
					<select
						value={tracking.selectedAutomationPrKey ?? ""}
						disabled={acting}
						onChange={(event) => {
							const prKey = event.target.value;
							if (prKey) {
								void runMutation(() =>
									client.workspace.prTracking.selectTaskAutomationPr.mutate({ taskId, prKey }),
								);
							}
						}}
						aria-label="Automation PR"
						className="max-w-[220px] rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary"
					>
						{tracking.selectedAutomationPrKey === null ? <option value="">Select a PR…</option> : null}
						{selectionCandidates.map((candidate) => (
							<option key={candidate.prKey ?? candidate.label} value={candidate.prKey ?? ""}>
								{candidate.label}
							</option>
						))}
					</select>
				</div>
			) : null}

			{blockers.length > 0 ? (
				<div className="mt-2 flex items-start gap-2 rounded-md border border-status-orange/40 bg-status-orange/10 px-2 py-1.5">
					<AlertTriangle size={13} className="mt-0.5 shrink-0 text-status-orange" />
					<div className="flex flex-col gap-0.5 text-xs text-status-orange">
						{blockers.map((blocker) => (
							<span key={blocker.kind}>{blocker.message}</span>
						))}
					</div>
				</div>
			) : null}

			<div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-text-secondary">
				{tracking.ownerLabel ? <span>Repairs owned by {tracking.ownerLabel}</span> : null}
				{tracking.selectedAutomationPrKey && blockers.some((blocker) => blocker.kind === "auth") ? (
					<button
						type="button"
						disabled={acting}
						onClick={() =>
							void runMutation(() => client.workspace.prTracking.refreshTaskPrSnapshot.mutate({ taskId }))
						}
						className="inline-flex items-center gap-1 rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary hover:bg-surface-3 disabled:opacity-50"
					>
						<RefreshCw size={12} />
						Retry PR tracking
					</button>
				) : null}
				{tracking.terminalStop ? (
					<button
						type="button"
						disabled={acting}
						onClick={() =>
							void runMutation(() => client.workspace.prTracking.resumeTaskPrTracking.mutate({ taskId }))
						}
						className="inline-flex items-center gap-1 rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary hover:bg-surface-3 disabled:opacity-50"
					>
						<RefreshCw size={12} />
						Resume PR tracking
					</button>
				) : null}
			</div>
		</div>
	);
}
