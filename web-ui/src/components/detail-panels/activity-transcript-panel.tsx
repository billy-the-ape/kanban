import { getTaskTranscriptAgentLabel } from "@runtime-agent-transcript-support";
import { describePromptBlockedSession, sessionCanAcceptPrompt } from "@runtime-task-display-state";
import { ArrowDownToLine, CircleStop, History, Loader2, MessagesSquare, Pause, Terminal, X } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ActivityEntryRow } from "@/components/detail-panels/activity-entry-row";
import { TaskSessionActions } from "@/components/detail-panels/task-session-actions";
import { TranscriptPromptComposer } from "@/components/detail-panels/transcript-prompt-composer";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useTaskTranscript } from "@/runtime/use-task-transcript";
import { captureAnchor, restoreAnchor, type TranscriptAnchor, type TranscriptRowPosition } from "./transcript-anchor";

/**
 * AA-ACTIVITY: the Activity transcript for a Pi or OpenCode task.
 *
 * This is what a task detail opens on, because reading a run in a terminal is a
 * different job from steering one: a reader wants to select and copy text, find
 * with the browser, scroll back through an hour of tool calls, and see which
 * turn is live now. The terminal stays one click away (`Open terminal`) for
 * approval prompts and every session whose history Kanban cannot read — an agent
 * with no structured history, a card with no bound session, or history older
 * than the bounded page Kanban reads.
 *
 * Typing no longer needs that click: while the session can still read input, the
 * panel carries a prompt box that writes to the same CLI the transcript is
 * showing, so a reader answers the run from where they are reading it.
 */

/** Within this many pixels of the last entry counts as "reading the live end". */
const FOLLOW_BOTTOM_THRESHOLD_PX = 80;
const LIVE_POLL_INTERVAL_MS = 2_500;

/** What one prompt send answered: whether it landed, and why not when it did not. */
export interface TranscriptPromptResult {
	ok: boolean;
	message?: string;
}

export interface ActivityTranscriptPanelProps {
	taskId: string;
	workspaceId: string | null;
	summary: RuntimeTaskSessionSummary | null;
	taskColumnId?: string;
	/** Only read while the panel is actually on screen. */
	isVisible?: boolean;
	/** Opens the task terminal pane. Optional so a host without a terminal lane
	 * (tests, embedders) still renders the transcript and simply has no button. */
	onOpenTerminal?: () => void;
	isOpeningTerminal?: boolean;
	/** Delivers a typed prompt to the card's live session. Absent for a host that
	 * has no input lane for this card (an archived column, an embedder). */
	onSendPrompt?: (text: string) => Promise<TranscriptPromptResult>;
	onStopSession?: () => Promise<void> | void;
	onPauseSession?: () => Promise<void>;
	isStopping?: boolean;
	onCommit?: () => void;
	onOpenPr?: () => void;
	isCommitLoading?: boolean;
	isOpenPrLoading?: boolean;
	showMoveToTrash?: boolean;
	onMoveToTrash?: () => void;
	isMoveToTrashLoading?: boolean;
	showComplete?: boolean;
	onComplete?: () => void;
	isCompleteLoading?: boolean;
	onCancelAutomaticAction?: () => void;
	cancelAutomaticActionLabel?: string | null;
	panelBackgroundColor?: string;
}

const stateLabels: Record<string, string> = {
	running: "Running",
	paused: "Paused",
	awaiting_review: "Ready for review",
	interrupted: "Interrupted",
	failed: "Failed",
	idle: "Idle",
};

const stateTagStyles: Record<string, string> = {
	running: "bg-status-green/15 text-status-green",
	paused: "bg-status-orange/15 text-status-orange",
	awaiting_review: "bg-status-orange/15 text-status-orange",
	interrupted: "bg-status-red/15 text-status-red",
	failed: "bg-status-red/15 text-status-red",
};

function isNearBottom(element: HTMLElement): boolean {
	return element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_BOTTOM_THRESHOLD_PX;
}

/**
 * Rendered rows, top to bottom, as distances from the container's top edge. Each
 * row carries its stable entry id, so an anchor survives paging, polling, and a
 * session restart without a registered ref per row.
 */
function rowPositions(container: HTMLElement): TranscriptRowPosition[] {
	const containerRect = container.getBoundingClientRect();
	const positions: TranscriptRowPosition[] = [];
	for (const row of container.querySelectorAll<HTMLElement>("[data-entry-id]")) {
		const id = row.dataset.entryId;
		if (!id) {
			continue;
		}
		const rect = row.getBoundingClientRect();
		positions.push({
			id,
			top: rect.top - containerRect.top,
			bottom: rect.bottom - containerRect.top,
		});
	}
	return positions;
}

export function ActivityTranscriptPanel(props: ActivityTranscriptPanelProps): ReactElement {
	const {
		taskId,
		workspaceId,
		summary,
		taskColumnId = "in_progress",
		isVisible = true,
		onOpenTerminal,
		isOpeningTerminal = false,
		onSendPrompt,
		onStopSession,
		onPauseSession,
		isStopping = false,
		panelBackgroundColor = "var(--color-surface-0)",
	} = props;
	const scrollRef = useRef<HTMLDivElement | null>(null);
	// Follow live output only while the reader is already at the last entry: an
	// agent that keeps working must not yank a reader who scrolled up.
	const isFollowingRef = useRef(true);
	const [isAtLiveEdge, setIsAtLiveEdge] = useState(true);
	// Tool output stays collapsed per entry id; ids are stable, so an expansion
	// survives paging, polling, and a re-render of the same page.
	const [openOutputIds, setOpenOutputIds] = useState<Set<string>>(new Set());
	// Reading position across a prepended page, held as the row the reader was
	// looking at rather than a height delta. A height delta cannot tell the page the
	// reader asked for apart from a live page that happened to land first — and a
	// page above the anchor and a page appended below it need opposite treatment, so
	// one formula covering both shifted the reader for one of them. Re-positioning
	// the anchor row is correct for either, and a no-op when nothing moved.
	const pendingAnchorRef = useRef<TranscriptAnchor | null>(null);
	// A draft belongs to the conversation being read, so it survives every re-render
	// of this card (a poll, an expanded tool row) and is dropped when the reader
	// switches cards. Clearing it on unmount instead would punish a reader who
	// blinked at a long tool row mid-sentence.
	const [promptDraft, setPromptDraft] = useState("");
	const [isSendingPrompt, setIsSendingPrompt] = useState(false);
	const [promptError, setPromptError] = useState<string | null>(null);
	// A prompt can outlive the card it was typed for: the reader may click another
	// card while the write is in flight, and its failure line must not be painted
	// onto a card that never asked for it.
	const activeTaskIdRef = useRef(taskId);

	const turnKey = useMemo(
		() => [summary?.state ?? "none", summary?.startedAt ?? "none", summary?.exitCode ?? "none"].join(":"),
		[summary?.exitCode, summary?.startedAt, summary?.state],
	);
	const isWorking = summary?.state === "running";

	const transcript = useTaskTranscript({
		taskId,
		workspaceId,
		enabled: isVisible && workspaceId !== null,
		pollIntervalMs: isWorking ? LIVE_POLL_INTERVAL_MS : null,
		turnKey,
	});
	const { entries, isLoading, isLoadingOlder, isRefreshing, hasOlder, hasNewer, unsupported, message, error } =
		transcript;

	useEffect(() => {
		const switched = activeTaskIdRef.current !== taskId;
		activeTaskIdRef.current = taskId;
		isFollowingRef.current = true;
		if (switched) {
			setPromptDraft("");
			setPromptError(null);
			setIsSendingPrompt(false);
		}
	}, [taskId]);

	const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
		const container = scrollRef.current;
		if (!container) {
			return;
		}
		if (typeof container.scrollTo === "function") {
			container.scrollTo({ top: container.scrollHeight, behavior });
		}
		container.scrollTop = container.scrollHeight;
		isFollowingRef.current = true;
		setIsAtLiveEdge(true);
	}, []);

	// Restore the reading position after a page was prepended, then keep the
	// newest page pinned when the reader had been at the bottom.
	useLayoutEffect(() => {
		const container = scrollRef.current;
		if (!container) {
			return;
		}
		const pending = pendingAnchorRef.current;
		if (pending) {
			const restored = restoreAnchor(pending, rowPositions(container), container.scrollTop);
			if (restored.scrollTop !== container.scrollTop) {
				container.scrollTop = restored.scrollTop;
			}
			if (restored.release) {
				pendingAnchorRef.current = null;
			}
			return;
		}
		if (isFollowingRef.current) {
			container.scrollTop = container.scrollHeight;
			setIsAtLiveEdge(true);
			return;
		}
		setIsAtLiveEdge(isNearBottom(container));
	}, [entries]);

	// The first page lands after the mount, so open on the newest entry once
	// there is anything to show.
	useEffect(() => {
		if (entries.length === 0) {
			return;
		}
		const container = scrollRef.current;
		if (container && isFollowingRef.current) {
			container.scrollTop = container.scrollHeight;
		}
	}, [taskId, entries.length]);

	const handleScroll = useCallback(() => {
		const container = scrollRef.current;
		if (!container) {
			return;
		}
		const near = isNearBottom(container);
		isFollowingRef.current = near;
		setIsAtLiveEdge(near);
	}, []);

	const handleLoadOlder = useCallback(async () => {
		const container = scrollRef.current;
		if (container) {
			pendingAnchorRef.current = captureAnchor(rowPositions(container));
			isFollowingRef.current = false;
		}
		const applied = await transcript.loadOlder();
		if (!applied) {
			// Nothing was prepended, so the staked reading position must not survive
			// to some later layout pass, and the reader is still where they were.
			pendingAnchorRef.current = null;
			if (container) {
				isFollowingRef.current = isNearBottom(container);
				setIsAtLiveEdge(isFollowingRef.current);
			}
		}
	}, [transcript.loadOlder]);

	const handleJumpToLatest = useCallback(async () => {
		await transcript.jumpToLatest();
		scrollToBottom("smooth");
	}, [scrollToBottom, transcript.jumpToLatest]);

	/**
	 * Writes the draft to the card's own session. What the CLI then does with it —
	 * answer an approval, take the next turn, fold it into the turn it is running —
	 * is the agent's business; this only promises the bytes reached a session that
	 * could read them.
	 */
	const handleSendPrompt = useCallback(async () => {
		const text = promptDraft.trim();
		if (!onSendPrompt || text.length === 0 || isSendingPrompt) {
			return;
		}
		const targetTaskId = taskId;
		setIsSendingPrompt(true);
		setPromptError(null);
		try {
			const result = await onSendPrompt(text);
			if (activeTaskIdRef.current !== targetTaskId) {
				return;
			}
			if (result.ok) {
				// The box empties only once the text is in the session, so a send that
				// failed leaves the draft next to the reason it failed.
				setPromptDraft("");
				// A reader who has just spoken wants the answer: follow the live end again
				// even if they had scrolled up a page to read something earlier.
				scrollToBottom("smooth");
			} else {
				setPromptError(result.message ?? "Could not send the prompt to this session.");
			}
		} catch (error) {
			// A dropped request is still an answer the reader needs: without this the
			// box just refills itself and says nothing about why.
			if (activeTaskIdRef.current === targetTaskId) {
				setPromptError(error instanceof Error ? error.message : "Could not send the prompt to this session.");
			}
		} finally {
			setIsSendingPrompt(false);
		}
	}, [isSendingPrompt, onSendPrompt, promptDraft, scrollToBottom, taskId]);

	const toggleOutput = useCallback((id: string) => {
		setOpenOutputIds((current) => {
			const next = new Set(current);
			if (next.has(id)) {
				next.delete(id);
			} else {
				next.add(id);
			}
			return next;
		});
	}, []);

	const stateLabel = stateLabels[summary?.state ?? "idle"] ?? stateLabels.idle;
	const stateTagStyle = stateTagStyles[summary?.state ?? "idle"] ?? "bg-surface-3 text-text-secondary";
	const agentLabel = transcript.agentId ? getTaskTranscriptAgentLabel(transcript.agentId) : "Activity";
	// The transcript names its agent only once the first page has landed, but the
	// session summary already knows who would read a prompt, so a box rendered in
	// that first frame never tells the reader to "Tell Activity what to do next".
	const promptAgentLabel = getTaskTranscriptAgentLabel(transcript.agentId ?? summary?.agentId);
	const handleSessionAction = onPauseSession ?? onStopSession;
	const actionLabel = onPauseSession ? "Pause session" : "Stop session";
	const canStop = onPauseSession
		? summary?.state === "running" && summary.pid !== null
		: summary?.state === "running" || summary?.state === "awaiting_review";
	const showFallback = unsupported !== null && entries.length === 0 && !isLoading;
	// A prompt goes to the CLI's own input, so the panel offers the box exactly when
	// there is an input to write to, and says what to do otherwise rather than
	// showing a box that would swallow the text.
	const canAcceptPrompt = sessionCanAcceptPrompt(summary);
	const blockedPromptHint = describePromptBlockedSession(summary, promptAgentLabel);

	return (
		// Radix `Tooltip` refuses to render without a provider, and this panel is
		// mounted in views that do not always have one, so it owns its provider
		// instead of depending on the host layout.
		<TooltipProvider>
			<div
				className="flex min-h-0 min-w-0 flex-1 flex-col"
				style={{ background: panelBackgroundColor }}
				data-testid="activity-transcript-panel"
			>
				<div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
					<span
						className={cn("inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium", stateTagStyle)}
					>
						{stateLabel}
					</span>
					<span className="truncate text-[11px] text-text-secondary" title={transcript.sessionId ?? undefined}>
						{agentLabel}
						{transcript.sessionId ? ` · ${transcript.sessionId.slice(0, 12)}…` : ""}
					</span>
					{/* The card's own hook activity is the live line: what the agent is doing
						right now, including an approval it is parked on, which is when the
						terminal is the only place the run can move forward. */}
					{transcript.turn?.activityText ? (
						<span
							className={cn(
								"min-w-0 flex-1 truncate text-[11px]",
								summary?.state === "awaiting_review" ? "text-status-orange" : "text-text-tertiary",
							)}
							title={transcript.turn.activityText}
						>
							{transcript.turn.activityText}
						</span>
					) : null}
					{isRefreshing ? <Spinner size={12} /> : null}
					<div className="ml-auto flex items-center gap-1">
						{!isAtLiveEdge || hasNewer ? (
							<Button
								variant="ghost"
								size="sm"
								icon={<ArrowDownToLine size={14} />}
								onClick={handleJumpToLatest}
							>
								Jump to latest
							</Button>
						) : null}
						{onOpenTerminal ? (
							<Tooltip side="bottom" content="Open the terminal to answer an approval prompt">
								<Button
									variant="default"
									size="sm"
									icon={
										isOpeningTerminal ? (
											<Loader2 size={14} className="animate-spin" />
										) : (
											<Terminal size={14} />
										)
									}
									onClick={onOpenTerminal}
									disabled={isOpeningTerminal}
								>
									Open terminal
								</Button>
							</Tooltip>
						) : null}
						{handleSessionAction ? (
							<Tooltip side="bottom" content={canStop ? actionLabel : null}>
								<Button
									icon={
										isStopping ? (
											<Spinner size={12} />
										) : onPauseSession ? (
											<Pause size={14} />
										) : (
											<CircleStop size={14} />
										)
									}
									variant="ghost"
									size="sm"
									onClick={() => {
										void handleSessionAction();
									}}
									disabled={!canStop || isStopping}
									aria-label={actionLabel}
								/>
							</Tooltip>
						) : null}
					</div>
				</div>

				{showFallback ? (
					<TranscriptFallback
						reason={unsupported}
						message={message}
						error={error}
						onOpenTerminal={onOpenTerminal}
						agentLabel={agentLabel}
					/>
				) : (
					<div className="relative flex min-h-0 flex-1 flex-col">
						{hasOlder ? (
							<div className="flex items-center gap-2 border-b border-border/60 bg-surface-1 px-3 py-1.5">
								<Button
									variant="ghost"
									size="sm"
									icon={isLoadingOlder ? <Spinner size={12} /> : <History size={14} />}
									onClick={() => {
										void handleLoadOlder();
									}}
									disabled={isLoadingOlder}
								>
									Load older
								</Button>
								<span className="text-[11px] text-text-tertiary">
									Showing the newest {entries.length} entries.
								</span>
							</div>
						) : null}
						{error ? (
							<div className="flex items-center gap-2 border-b border-status-red/30 bg-status-red/10 px-3 py-1.5 text-[12px] text-status-red">
								<span className="min-w-0 flex-1 truncate">{error}</span>
								<Button
									variant="ghost"
									size="sm"
									icon={<X size={12} />}
									aria-label="Dismiss transcript error"
									onClick={() => {
										// The error clears itself on the next successful read.
										void transcript.refresh();
									}}
								/>
							</div>
						) : null}
						<div
							ref={scrollRef}
							onScroll={handleScroll}
							className="min-h-0 flex-1 overflow-y-auto select-text"
							tabIndex={0}
							aria-label="Task activity transcript"
							role="log"
							aria-live="polite"
						>
							{isLoading && entries.length === 0 ? (
								<div className="flex items-center gap-2 px-3 py-3 text-[12px] text-text-secondary">
									<Spinner size={12} />
									Loading {agentLabel} activity…
								</div>
							) : entries.length === 0 ? (
								<div className="px-3 py-3 text-[12px] text-text-secondary">
									{isWorking
										? `${agentLabel} has not written anything yet.`
										: "No activity recorded for this task yet."}
								</div>
							) : (
								entries.map((entry) => (
									<ActivityEntryRow
										key={entry.id}
										entry={entry}
										isOutputOpen={openOutputIds.has(entry.id)}
										onToggleOutput={() => toggleOutput(entry.id)}
										onOpenTerminal={onOpenTerminal}
									/>
								))
							)}
							{!hasOlder && message && entries.length > 0 ? (
								<div className="flex flex-wrap items-center gap-2 px-3 py-2 text-[11px] text-text-tertiary">
									<MessagesSquare size={12} />
									<span>{message}</span>
									{onOpenTerminal ? (
										<button
											type="button"
											onClick={onOpenTerminal}
											className="text-accent hover:text-accent-hover"
										>
											Open terminal
										</button>
									) : null}
								</div>
							) : null}
						</div>
						{hasNewer && !isAtLiveEdge ? (
							<div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2">
								<Button
									variant="primary"
									size="sm"
									className="pointer-events-auto shadow-lg"
									icon={<ArrowDownToLine size={12} />}
									onClick={handleJumpToLatest}
								>
									Newer activity — jump to latest
								</Button>
							</div>
						) : null}
					</div>
				)}

				{promptError ? (
					<div className="flex items-center gap-2 border-t border-status-red/30 bg-status-red/10 px-3 py-1.5 text-[12px] text-status-red">
						<span className="min-w-0 flex-1">{promptError}</span>
						{onOpenTerminal ? (
							<button
								type="button"
								onClick={onOpenTerminal}
								className="shrink-0 text-accent hover:text-accent-hover"
							>
								Open terminal
							</button>
						) : null}
						<Button
							variant="ghost"
							size="sm"
							icon={<X size={12} />}
							aria-label="Dismiss prompt error"
							onClick={() => {
								setPromptError(null);
							}}
						/>
					</div>
				) : null}
				{onSendPrompt ? (
					canAcceptPrompt ? (
						<TranscriptPromptComposer
							agentLabel={promptAgentLabel}
							value={promptDraft}
							onValueChange={setPromptDraft}
							onSend={() => {
								void handleSendPrompt();
							}}
							isSending={isSendingPrompt}
						/>
					) : (
						// Not a disabled box: there is no session behind this card to type at,
						// and an inert input reads as a broken one.
						<p className="border-t border-border px-3 py-2 text-[11px] leading-relaxed text-text-tertiary">
							{blockedPromptHint}
						</p>
					)
				) : null}
				<TaskSessionActions
					taskId={taskId}
					taskColumnId={taskColumnId}
					onCommit={props.onCommit}
					onOpenPr={props.onOpenPr}
					isCommitLoading={props.isCommitLoading}
					isOpenPrLoading={props.isOpenPrLoading}
					cancelAutomaticActionLabel={props.cancelAutomaticActionLabel}
					onCancelAutomaticAction={props.onCancelAutomaticAction}
					showComplete={props.showComplete}
					onComplete={props.onComplete}
					isCompleteLoading={props.isCompleteLoading}
					showMoveToTrash={props.showMoveToTrash}
					onMoveToTrash={props.onMoveToTrash}
					isMoveToTrashLoading={props.isMoveToTrashLoading}
				/>
			</div>
		</TooltipProvider>
	);
}

function TranscriptFallback({
	reason,
	message,
	error,
	onOpenTerminal,
	agentLabel,
}: {
	reason: string | null;
	message: string | null;
	error: string | null;
	onOpenTerminal?: () => void;
	agentLabel: string;
}): ReactElement {
	const heading =
		reason === "agent"
			? "No structured history"
			: reason === "session"
				? "This card is not bound to a readable session yet"
				: "Kanban could not read this history";
	return (
		<div className="flex min-h-0 flex-1 flex-col items-start gap-3 px-4 py-4">
			<div className="flex items-center gap-2 text-[13px] font-medium text-text-primary">
				<Terminal size={14} className="text-text-secondary" />
				{heading}
			</div>
			<p className="max-w-prose text-[12px] leading-relaxed text-text-secondary">
				{message ?? `${agentLabel} activity is only available in the terminal for this session.`}
				{error ? ` (${error})` : ""}
			</p>
			{onOpenTerminal ? (
				<Button variant="primary" size="sm" icon={<Terminal size={14} />} onClick={onOpenTerminal}>
					Open terminal
				</Button>
			) : null}
			<p className="max-w-prose text-[11px] leading-relaxed text-text-tertiary">
				The terminal is also where approval prompts are answered: an agent that stops to ask keeps the card in
				“Ready for review” until the prompt is answered there.
			</p>
		</div>
	);
}
