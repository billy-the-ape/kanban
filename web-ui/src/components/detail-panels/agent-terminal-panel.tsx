import "@xterm/xterm/css/xterm.css";

import { CircleStop, Command, Maximize2, MessageSquare, Minimize2, Pause, X } from "lucide-react";
import type { MutableRefObject, ReactElement } from "react";
import { useMemo, useState } from "react";

import { TaskSessionActions } from "@/components/detail-panels/task-session-actions";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { usePersistentTerminalSession } from "@/terminal/use-persistent-terminal-session";
import { isMacPlatform } from "@/utils/platform";

interface AgentTerminalSessionControls {
	clearTerminal: () => void;
	containerRef: MutableRefObject<HTMLDivElement | null>;
	isStopping: boolean;
	lastError: string | null;
	stopTerminal: () => Promise<void>;
	focusTerminal: () => void;
}

export interface AgentTerminalPanelProps {
	taskId: string;
	workspaceId: string | null;
	terminalEnabled?: boolean;
	baseRef?: string;
	summary: RuntimeTaskSessionSummary | null;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	onCommit?: () => void;
	onOpenPr?: () => void;
	isCommitLoading?: boolean;
	isOpenPrLoading?: boolean;
	taskColumnId?: string;
	onMoveToTrash?: () => void;
	onComplete?: () => void;
	isMoveToTrashLoading?: boolean;
	isCompleteLoading?: boolean;
	onCancelAutomaticAction?: () => void;
	cancelAutomaticActionLabel?: string | null;
	showMoveToTrash?: boolean;
	showComplete?: boolean;
	showSessionToolbar?: boolean;
	/** Render the Stop action inline instead of the full session toolbar, for views that hide it. */
	showStopControl?: boolean;
	onPauseSession?: () => Promise<void>;
	/**
	 * AA-ACTIVITY: returns this panel's slot to the Activity transcript. The
	 * transcript is the default view for an agent with structured history, and the
	 * terminal stays one click away for input and approvals.
	 */
	onBackToActivity?: () => void;
	onClose?: () => void;
	autoFocus?: boolean;
	minimalHeaderTitle?: string;
	minimalHeaderSubtitle?: string | null;
	panelBackgroundColor?: string;
	terminalBackgroundColor?: string;
	cursorColor?: string;
	isVisible?: boolean;
	onConnectionReady?: (taskId: string) => void;
	agentCommand?: string | null;
	onSendAgentCommand?: () => void;
	isExpanded?: boolean;
	onToggleExpand?: () => void;
}

function describeState(summary: RuntimeTaskSessionSummary | null): string {
	if (!summary) {
		return "No session yet";
	}
	if (summary.state === "running") {
		return "Running";
	}
	if (summary.state === "paused") {
		return "Paused";
	}
	if (summary.state === "awaiting_review") {
		return "Ready for review";
	}
	if (summary.state === "interrupted") {
		return "Interrupted";
	}
	if (summary.state === "failed") {
		return "Failed";
	}
	return "Idle";
}

type StatusTagStyle = "neutral" | "success" | "warning" | "danger";

function getStateTagStyle(summary: RuntimeTaskSessionSummary | null): StatusTagStyle {
	if (!summary) {
		return "neutral";
	}
	if (summary.state === "running") {
		return "success";
	}
	if (summary.state === "awaiting_review" || summary.state === "paused") {
		return "warning";
	}
	if (summary.state === "interrupted" || summary.state === "failed") {
		return "danger";
	}
	return "neutral";
}

const statusTagColors: Record<StatusTagStyle, string> = {
	neutral: "bg-surface-3 text-text-secondary",
	success: "bg-status-green/15 text-status-green",
	warning: "bg-status-orange/15 text-status-orange",
	danger: "bg-status-red/15 text-status-red",
};

function AgentTerminalPanelLayout({
	taskId,
	workspaceId,
	summary,
	onSummary,
	onCommit,
	onOpenPr,
	isCommitLoading = false,
	isOpenPrLoading = false,
	taskColumnId = "in_progress",
	onMoveToTrash,
	onComplete,
	isMoveToTrashLoading = false,
	isCompleteLoading = false,
	onCancelAutomaticAction,
	cancelAutomaticActionLabel,
	showMoveToTrash,
	showComplete,
	showSessionToolbar = true,
	showStopControl = false,
	onPauseSession,
	onBackToActivity,
	onClose,
	autoFocus: _autoFocus = false,
	minimalHeaderTitle = "Terminal",
	minimalHeaderSubtitle = null,
	panelBackgroundColor = "var(--color-surface-1)",
	terminalBackgroundColor = "var(--color-surface-1)",
	cursorColor: _cursorColor = "var(--color-text-primary)",
	isVisible: _isVisible = true,
	onConnectionReady: _onConnectionReady,
	agentCommand,
	onSendAgentCommand,
	isExpanded = false,
	onToggleExpand,
	sessionControls,
}: AgentTerminalPanelProps & { sessionControls: AgentTerminalSessionControls }): ReactElement {
	const { containerRef, lastError, isStopping, clearTerminal, stopTerminal, focusTerminal } = sessionControls;
	const [isResumingVibe, setIsResumingVibe] = useState(false);
	const [vibeResumeError, setVibeResumeError] = useState<string | null>(null);
	const actionLabel = onPauseSession ? "Pause" : "Stop";
	const canStop = onPauseSession
		? summary?.state === "running" && summary.pid !== null
		: summary?.state === "running" || summary?.state === "awaiting_review";
	// A hydrated Vibe record can survive a Kanban restart with no PTY behind it.
	// Only offer recovery when Kanban has the exact session UUID needed by the
	// adapter; otherwise the server will refuse rather than choose another session.
	const canResumeVibe =
		workspaceId !== null && summary?.agentId === "vibe" && summary.pid === null && Boolean(summary.externalSessionId);
	const handleResumeVibe = async () => {
		if (!canResumeVibe || !summary || workspaceId === null) {
			return;
		}
		setIsResumingVibe(true);
		setVibeResumeError(null);
		try {
			const client = getRuntimeTrpcClient(workspaceId);
			// The bottom terminal does not receive the card's baseRef. Read the
			// authoritative card instead of sending the empty string rejected by
			// parseTaskSessionStartRequest.
			const state = await client.workspace.getState.query();
			const card = state.board.columns.flatMap((column) => column.cards).find((entry) => entry.id === taskId);
			if (!card) {
				throw new Error(`Task "${taskId}" was not found on the workspace board.`);
			}
			// Reuse the existing exact-session resume path. In particular, do not
			// send the card's original prompt: `--resume UUID` is a reconnection,
			// not a new turn or a latest-session fallback.
			const payload = await client.runtime.startTaskSession.mutate({
				taskId,
				prompt: "",
				baseRef: card.baseRef,
				resumeFromTrash: true,
				agentId: "vibe",
				updateBaseRefBeforeStart: false,
			});
			if (!payload.ok || !payload.summary) {
				throw new Error(payload.error ?? "Could not resume the Vibe session.");
			}
			onSummary?.(payload.summary);
		} catch (error) {
			setVibeResumeError(error instanceof Error ? error.message : String(error));
		} finally {
			setIsResumingVibe(false);
		}
	};
	const handleSessionAction = () => {
		if (onPauseSession) {
			focusTerminal();
			void onPauseSession();
		} else {
			void stopTerminal();
		}
	};
	const statusLabel = useMemo(() => describeState(summary), [summary]);
	const statusTagStyle = useMemo(() => getStateTagStyle(summary), [summary]);
	const agentLabel = useMemo(() => {
		const normalizedCommand = agentCommand?.trim();
		if (!normalizedCommand) {
			return null;
		}
		return normalizedCommand.split(/\s+/)[0] ?? null;
	}, [agentCommand]);

	const statusTag = (
		<span
			className={`inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium ${statusTagColors[statusTagStyle]}`}
		>
			{statusLabel}
		</span>
	);
	// The full session toolbar owns the labelled Stop button. Views that hide it can opt
	// into this compact equivalent so stopping an active session stays reachable.
	const stopControl = showStopControl ? (
		<Tooltip side="top" content={canStop ? `${actionLabel} session` : null}>
			<Button
				icon={isStopping ? <Spinner size={12} /> : onPauseSession ? <Pause size={14} /> : <CircleStop size={14} />}
				variant="ghost"
				size="sm"
				onClick={handleSessionAction}
				disabled={!canStop || isStopping}
				aria-label={`${actionLabel} session`}
			/>
		</Tooltip>
	) : null;

	return (
		<div
			style={{
				display: "flex",
				flex: "1 1 0",
				flexDirection: "column",
				minWidth: 0,
				minHeight: 0,
				background: panelBackgroundColor,
			}}
		>
			{showSessionToolbar ? (
				<>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: 8,
							padding: "8px 12px",
						}}
					>
						<div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>{statusTag}</div>
						<div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
							<Button variant="default" size="sm" onClick={clearTerminal}>
								Clear
							</Button>
							<Button
								variant="default"
								size="sm"
								onClick={handleSessionAction}
								disabled={!canStop || isStopping}
							>
								{actionLabel}
							</Button>
						</div>
					</div>
					<div className="h-px bg-border" />
				</>
			) : onClose || showStopControl || onBackToActivity ? (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 8,
						padding: "6px 0 0 3px",
					}}
				>
					<div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
						{onClose ? (
							<>
								<span className="text-text-secondary" style={{ fontSize: 12 }}>
									{minimalHeaderTitle}
								</span>
								{minimalHeaderSubtitle ? (
									<span
										className="truncate font-mono text-text-secondary"
										style={{ fontSize: 10 }}
										title={minimalHeaderSubtitle}
									>
										{minimalHeaderSubtitle}
									</span>
								) : null}
							</>
						) : (
							/* With no close button this row is the panel's only header, so it shows the status. */
							statusTag
						)}
					</div>
					<div style={{ display: "flex", alignItems: "center", gap: 2, marginRight: "-6px" }}>
						{onBackToActivity ? (
							<Tooltip side="top" content="Back to the activity transcript">
								<Button
									icon={<MessageSquare size={12} />}
									variant="ghost"
									size="sm"
									onClick={onBackToActivity}
									aria-label="Back to activity"
								/>
							</Tooltip>
						) : null}
						{agentLabel && onSendAgentCommand ? (
							<Tooltip side="top" content={`Run ${agentLabel}`}>
								<Button
									icon={<MessageSquare size={12} />}
									variant="ghost"
									size="sm"
									onClick={onSendAgentCommand}
									aria-label={`Run ${agentLabel}`}
								/>
							</Tooltip>
						) : null}
						{stopControl}
						{onToggleExpand ? (
							<Tooltip
								side="top"
								content={
									<span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
										<span>{isExpanded ? "Collapse" : "Expand"}</span>
										<span
											style={{ display: "inline-flex", alignItems: "center", gap: 2, whiteSpace: "nowrap" }}
										>
											<span>(</span>
											{isMacPlatform ? <Command size={11} /> : <span style={{ fontSize: 11 }}>Ctrl</span>}
											<span>+ M)</span>
										</span>
									</span>
								}
							>
								<Button
									icon={isExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
									variant="ghost"
									size="sm"
									onClick={onToggleExpand}
									aria-label={isExpanded ? "Collapse terminal" : "Expand terminal"}
								/>
							</Tooltip>
						) : null}
						{onClose ? (
							<Button
								icon={<X size={14} />}
								variant="ghost"
								size="sm"
								onClick={onClose}
								aria-label="Close terminal"
							/>
						) : null}
					</div>
				</div>
			) : null}
			<div
				style={{
					position: "relative",
					flex: "1 1 0",
					minHeight: 0,
					overflow: "hidden",
					padding: "3px 1.5px 3px 3px",
				}}
			>
				<div
					ref={containerRef}
					className="kb-terminal-container"
					style={{ height: "100%", width: "100%", background: terminalBackgroundColor }}
				/>
				{canResumeVibe ? (
					<div
						style={{
							position: "absolute",
							inset: 0,
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							background: terminalBackgroundColor,
							padding: 16,
							zIndex: 10,
						}}
						data-testid="vibe-terminal-recovery"
					>
						<div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 360, textAlign: "center" }}>
							<span style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>
								Vibe’s process is not running. Resume its saved conversation without replaying the original
								prompt.
							</span>
							<Button
								variant="primary"
								size="sm"
								onClick={() => void handleResumeVibe()}
								disabled={isResumingVibe}
								icon={isResumingVibe ? <Spinner size={12} /> : undefined}
								data-testid="resume-vibe-session-button"
							>
								{isResumingVibe ? "Resuming Vibe…" : "Resume Vibe session"}
							</Button>
							{vibeResumeError ? (
								<span style={{ fontSize: 12, color: "var(--color-status-red)" }} role="alert">
									{vibeResumeError}
								</span>
							) : null}
						</div>
					</div>
				) : null}
			</div>
			{lastError ? (
				<div className="flex gap-2 rounded-none border-t border-status-red/30 bg-status-red/10 p-3 text-[13px] text-status-red">
					{lastError}
				</div>
			) : null}
			<TaskSessionActions
				taskId={taskId}
				taskColumnId={taskColumnId}
				onCommit={onCommit}
				onOpenPr={onOpenPr}
				isCommitLoading={isCommitLoading}
				isOpenPrLoading={isOpenPrLoading}
				cancelAutomaticActionLabel={cancelAutomaticActionLabel}
				onCancelAutomaticAction={onCancelAutomaticAction}
				showComplete={showComplete}
				onComplete={onComplete}
				isCompleteLoading={isCompleteLoading}
				showMoveToTrash={showMoveToTrash}
				onMoveToTrash={onMoveToTrash}
				isMoveToTrashLoading={isMoveToTrashLoading}
			/>
		</div>
	);
}

export function AgentTerminalPanel(props: AgentTerminalPanelProps): ReactElement {
	// enabled gates whether this panel should keep a live persistent terminal connection.
	// We disable it for non-active task contexts so backlog and trash views do not keep extra websocket sockets open.
	const sessionControls = usePersistentTerminalSession({
		taskId: props.taskId,
		workspaceId: props.workspaceId,
		enabled: props.terminalEnabled ?? true,
		onSummary: props.onSummary,
		onConnectionReady: props.onConnectionReady,
		autoFocus: props.autoFocus,
		isVisible: props.isVisible,
		sessionStartedAt: props.summary?.startedAt ?? null,
		sessionSummary: props.summary,
		baseRef: props.baseRef,
		terminalBackgroundColor: props.terminalBackgroundColor ?? "var(--color-surface-1)",
		cursorColor: props.cursorColor ?? "var(--color-text-primary)",
	});

	return <AgentTerminalPanelLayout {...props} sessionControls={sessionControls} />;
}
